import { describe, expect, it } from 'vitest';
import { CALL_KEY_TTL_MS, CALL_LOST_AFTER_MS, upstreamKeyProperty } from '../../src/modules/gateway/call-keys.js';
import { REST_BASE_URL, REST_HOST } from '../upstream/fake-rest.js';
import { auditRows, createGatewayHarness, defaultTools, type Payload, payload } from './gateway-harness.js';

/** Repeating a call that writes, safely (ADR 0057). */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };
const KEYED = {
  type: 'object' as const,
  properties: { text: { type: 'string' }, idempotency_key: { type: 'string' } },
};

async function setup({ allowed = true } = {}) {
  const clock = { at: Date.UTC(2026, 11, 23, 9) };
  const sent: Payload[] = [];
  const gate: { wait: Promise<void> | null; fail: boolean; status: number } = { wait: null, fail: false, status: 200 };
  const h = await createGatewayHarness(
    { API_VAULT_ENABLED: 'true' },
    {
      now: () => clock.at,
      approvalWaitMs: 0,
      sleep: async (ms) => {
        clock.at += ms;
      },
    },
    {
      intercept: async (request) => {
        const url = new URL(request.url);
        if (url.hostname === REST_HOST) {
          sent.push({ header: request.headers.get('idempotency-key') });
          return Response.json({ ok: gate.status < 400 }, { status: gate.status });
        }
        if (request.method !== 'POST') return undefined;
        const body = await request.clone().text();
        if (!body.includes('"tools/call"')) return undefined;
        const { params } = JSON.parse(body) as Payload;
        sent.push({ name: params.name, ...params.arguments });
        if (gate.wait) await gate.wait;
        if (gate.fail) throw new TypeError('connection reset');
        return undefined;
      },
    },
  );
  h.tools.current = [
    ...defaultTools(),
    { name: 'hop_meta', description: 'A write tool', inputSchema: OBJECT },
    { name: 'create_order', description: 'A write tool that takes a key', inputSchema: KEYED },
  ];
  const manager = await h.token(MANAGE, 'user-1', 'console');
  const added = await h.addConnection(manager);
  expect(added.status).toBe(201);
  if (allowed) {
    const rule = { action: 'invoke', effect: 'allow', level: 'connection', target: added.json.connection.id };
    expect((await h.api('POST', '/policies', manager, rule)).status).toBe(201);
  }
  const client = async (name: string) => {
    const agent = await h.mcp(await h.token(AGENT, 'user-1', name));
    return async (idempotencyKey: string | undefined, args: Payload = { text: 'go' }, extra: Payload = {}) =>
      (await agent.callTool({
        name: 'mcp_call_tool',
        arguments: { server: 'upstream', tool: 'hop_meta', arguments: args, idempotencyKey, ...extra },
      })) as Payload;
  };
  return { ...h, clock, sent, gate, manager, client, call: await client('agent') };
}

const text = (result: Payload) => result.content[0]?.text as string;
const code = (result: Payload) => (result.isError ? payload(result).error.code : 'ok');

describe('a write named with an idempotency key', () => {
  it('is sent once, and every repeat gets the first answer', async () => {
    const h = await setup();
    const first = await h.call('order-1');
    expect(text(first)).toBe('meta');
    const again = await h.call('order-1');
    expect(text(again)).toBe('meta');
    expect(again._meta['best.agentkit/sentAt']).toBe(new Date(h.clock.at).toISOString());
    expect(h.sent).toHaveLength(1);
    // The same key never answers another call, and another key is another call.
    expect(code(await h.call('order-1', { text: 'other' }))).toBe('idempotency_conflict');
    expect(h.sent).toHaveLength(1);
    await h.call('order-2');
    await h.call(undefined);
    expect(h.sent).toHaveLength(3);
    // Another client's keys are its own.
    await (await h.client('other-agent'))('order-1');
    expect(h.sent).toHaveLength(4);

    const repeats = await auditRows(h, 'gateway.tool.repeat');
    expect(repeats.map((row) => [row.outcome, row.detail.reason])).toEqual([
      ['success', 'key_done'],
      ['denied', 'key_conflict'],
    ]);
    const stored = JSON.stringify((await h.db.prepare('SELECT * FROM call_keys').all()).results);
    expect(stored).not.toContain('order-1');
    expect(stored).not.toContain('content');
  });

  it('forgets the key after a day', async () => {
    const h = await setup();
    await h.call('daily');
    h.clock.at += CALL_KEY_TTL_MS;
    await h.call('daily');
    expect(h.sent).toHaveLength(2);
    h.clock.at += CALL_KEY_TTL_MS;
    await h.call('another');
    expect((await h.db.prepare('SELECT * FROM call_keys').all()).results).toHaveLength(1);
  });

  it('is not sent again while the first call still runs', async () => {
    const h = await setup();
    let open = () => {};
    h.gate.wait = new Promise((resolve) => {
      open = resolve;
    });
    const first = h.call('slow');
    while (h.sent.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(code(await h.call('slow'))).toBe('call_in_progress');
    open();
    expect(text(await first)).toBe('meta');
    expect(text(await h.call('slow'))).toBe('meta');
    expect(h.sent).toHaveLength(1);
  });

  it('is not sent again when nobody knows what became of it, and says so', async () => {
    const h = await setup();
    h.gate.fail = true;
    const lost = await h.call('order-1');
    expect(payload(lost).error).toMatchObject({ outcome: 'unknown', retryable: false });
    expect(payload(lost).error.remediation).toContain('takes no idempotency key');
    h.gate.fail = false;
    expect(payload(await h.call('order-1')).error).toMatchObject({ code: 'outcome_unknown', retryable: false });
    expect(h.sent).toHaveLength(1);
    expect(text(await h.call('order-1-again'))).toBe('meta');
  });

  it('treats a call whose runtime stopped as unknown', async () => {
    const h = await setup();
    await h.call('order-1');
    await h.db.prepare("UPDATE call_keys SET state = 'sent', result_sealed = NULL").run();
    expect(code(await h.call('order-1'))).toBe('call_in_progress');
    h.clock.at += CALL_LOST_AFTER_MS;
    expect(code(await h.call('order-1'))).toBe('outcome_unknown');
    expect(h.sent).toHaveLength(1);
  });

  it('gives an upstream that takes a key its own, the same one on every repeat', async () => {
    const h = await setup();
    const order = { tool: 'create_order' };
    h.gate.fail = true;
    const lost = payload(await h.call('order-1', undefined, order)).error;
    expect(lost).toMatchObject({ outcome: 'unknown', retryable: true });
    expect(lost.remediation).toContain('the same idempotencyKey');
    h.gate.fail = false;
    await h.call('order-1', undefined, order);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0]?.idempotency_key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(h.sent[1]?.idempotency_key).toBe(h.sent[0]?.idempotency_key);
    await (await h.client('other-agent'))('order-1', undefined, order);
    expect(h.sent[2]?.idempotency_key).not.toBe(h.sent[0]?.idempotency_key);
    // One the caller wrote itself is left as it is.
    await h.call('order-2', { text: 'go', idempotency_key: 'mine' }, order);
    expect(h.sent[3]?.idempotency_key).toBe('mine');
  });

  it('is asked for once and answered after the approval, however often it is repeated', async () => {
    const h = await setup({ allowed: false });
    const held = payload(await h.call('order-1'));
    expect(held.status).toBe('approval_required');
    expect(payload(await h.call('order-1')).approvalId).toBe(held.approvalId);
    expect(payload(await h.call('order-2')).approvalId).not.toBe(held.approvalId);
    const decided = await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' });
    expect(decided.status).toBe(200);
    for (let i = 0; i < 3; i += 1) expect(text(await h.call('order-1'))).toBe('meta');
    expect(h.sent).toHaveLength(1);
  });

  it('ignores the key of a read', async () => {
    const h = await setup();
    for (let i = 0; i < 2; i += 1) await h.call('same', { text: 'hi' }, { tool: 'echo' });
    expect(h.sent).toHaveLength(2);
  });

  it('sends the header an API declares, and frees the key when the API refused the request', async () => {
    const h = await setup();
    const created = await h.api('POST', '/connections', h.manager, {
      kind: 'rest',
      name: 'shop',
      environment: { baseUrl: REST_BASE_URL },
      operations: [
        {
          name: 'pay',
          method: 'POST',
          path: '/pay',
          risk: 'write',
          parameters: [{ name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }],
        },
        { name: 'refund', method: 'POST', path: '/refund', risk: 'write' },
      ],
    });
    expect(created.status, JSON.stringify(created.json)).toBe(201);
    const id = created.json.connection.id;
    const reviewer = await h.token(MANAGE, 'user-1', 'reviewer');
    for (const item of (await h.api('GET', `/connections/${id}/tools`, h.manager)).json.items as Payload[]) {
      const approve = { approve: true, fingerprint: item.fingerprint };
      expect((await h.api('PATCH', `/connections/${id}/tools/${item.name}`, reviewer, approve)).status).toBe(200);
    }
    const rule = { action: 'invoke', effect: 'allow', level: 'connection', target: id };
    expect((await h.api('POST', '/policies', h.manager, rule)).status).toBe(201);

    const pay = () => h.call('invoice-7', {}, { server: 'shop', tool: 'pay' });
    expect((await pay()).isError).toBeFalsy();
    await pay();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]?.header).toMatch(/^[0-9a-f-]{36}$/);

    const refund = () => h.call('refund-7', {}, { server: 'shop', tool: 'refund' });
    h.gate.status = 429;
    expect((await refund()).isError).toBe(true);
    h.gate.status = 200;
    expect((await refund()).isError).toBeFalsy();
    // A server error may have come after the change, so that answer stays.
    h.gate.status = 500;
    const failing = () => h.call('refund-8', {}, { server: 'shop', tool: 'refund' });
    expect((await failing()).isError).toBe(true);
    h.gate.status = 200;
    expect((await failing()).isError).toBe(true);
    expect(h.sent).toHaveLength(4);
  });
});

describe('upstreamKeyProperty', () => {
  it('knows the usual spellings, as strings only', () => {
    const named = (name: string, type = 'string') => upstreamKeyProperty({ properties: { a: {}, [name]: { type } } });
    for (const name of ['Idempotency-Key', 'idempotencyKey', 'idempotency_key']) expect(named(name)).toBe(name);
    expect(named('idempotency_key', 'boolean')).toBeUndefined();
    expect(named('key')).toBeUndefined();
    expect(upstreamKeyProperty(null)).toBeUndefined();
  });
});
