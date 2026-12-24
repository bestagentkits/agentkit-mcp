import { describe, expect, it } from 'vitest';
import {
  CALL_KEY_TTL_MS,
  keyDigest,
  MAX_KEPT_ANSWERS,
  trimsAnswers,
  upstreamKeyProperty,
} from '../../src/modules/gateway/call-keys.js';
import { CALL_LOST_AFTER_MS } from '../../src/modules/gateway/limits.js';
import { REST_BASE_URL, REST_HOST } from '../upstream/fake-rest.js';
import { auditRows, createGatewayHarness, defaultTools, type Payload, payload } from './gateway-harness.js';

/** Repeating a call that writes, safely (ADR 0057). */

const MANAGE = 'mcp:manage';
const AGENT = 'mcp:discover mcp:invoke';
const OBJECT = { type: 'object' as const, properties: { text: { type: 'string' } } };
const OPTIONAL_KEY = { anyOf: [{ type: 'string' }, { type: 'null' }], default: null };
const SHORT_KEY = {
  type: 'object' as const,
  properties: { text: { type: 'string' }, idempotency_key: { type: 'string', maxLength: 8 } },
};
const KEYED = {
  type: 'object' as const,
  properties: { text: { type: 'string' }, idempotency_key: { type: 'string' } },
};

async function setup({ allowed = true } = {}) {
  const clock = { at: Date.UTC(2026, 11, 23, 9) };
  const sent: Payload[] = [];
  const gate: { wait: Promise<void> | null; fail: boolean; status: number; rpcError: boolean } = {
    wait: null,
    fail: false,
    status: 200,
    rpcError: false,
  };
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
        const { id, params } = JSON.parse(body) as Payload;
        sent.push({ name: params.name, ...params.arguments });
        if (gate.wait) await gate.wait;
        if (gate.fail) throw new TypeError('connection reset');
        if (params.name === 'create_order' && !gate.rpcError) {
          const result = { content: [{ type: 'text', text: 'ordered' }] };
          return Response.json({ jsonrpc: '2.0', id, result });
        }
        if (gate.rpcError) {
          return Response.json({ jsonrpc: '2.0', id, error: { code: -32603, message: 'saved, then failed' } });
        }
        return undefined;
      },
    },
  );
  h.tools.current = [
    ...defaultTools(),
    { name: 'hop_meta', description: 'A write tool', inputSchema: OBJECT },
    { name: 'create_order', description: 'A write tool that takes a key', inputSchema: KEYED },
    {
      name: 'create_invoice',
      description: 'A write tool that takes a short key',
      inputSchema: SHORT_KEY,
    },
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

  it('keeps an error the upstream answered, which may have come after the change', async () => {
    const h = await setup();
    h.gate.rpcError = true;
    const first = payload(await h.call('order-1')).error;
    expect(first).toMatchObject({ code: 'tool_error' });
    expect(first.remediation).toContain('use a new idempotencyKey');
    h.gate.rpcError = false;
    expect(payload(await h.call('order-1')).error).toEqual(first);
    expect(h.sent).toHaveLength(1);
    // An upstream that has the key may be asked again.
    h.gate.rpcError = true;
    const order = { tool: 'create_order' };
    expect(code(await h.call('order-2', undefined, order))).toBe('tool_error');
    h.gate.rpcError = false;
    expect(code(await h.call('order-2', undefined, order))).toBe('ok');
    expect(h.sent).toHaveLength(3);
  });

  it('answers the exact repeat of an approved call the agent sent itself', async () => {
    const h = await setup({ allowed: false });
    // Over what the approval page shows, so the gateway leaves the sending to the agent.
    const args = { text: 'x'.repeat(20_000) };
    const held = payload(await h.call('order-1', args));
    // The key names this call from now on.
    expect(code(await h.call('order-1', { text: 'other' }))).toBe('idempotency_conflict');
    await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' });
    expect(h.sent).toHaveLength(0);
    for (let i = 0; i < 2; i += 1) {
      expect(text(await h.call('order-1', args, { approvalId: held.approvalId }))).toBe('meta');
    }
    expect(text(await h.call('order-1', args))).toBe('meta');
    expect(h.sent).toHaveLength(1);
  });

  it('says so when it no longer has the answer, and sends nothing', async () => {
    const h = await setup();
    await h.call('order-1');
    await h.db.prepare('UPDATE call_keys SET result_sealed = NULL').run();
    expect(payload(await h.call('order-1')).status).toBe('already_sent');
    expect(h.sent).toHaveLength(1);
  });

  it('keeps the latest answers of an owner only', async () => {
    const h = await setup();
    await h.call('order-1');
    await h.db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
         INSERT INTO call_keys (owner, client_id, key_digest, connection_id, tool_name, args_digest, destination, state,
           result_sealed, sent_at, expires_at) SELECT owner, client_id, 'k' || i, connection_id, tool_name, args_digest, destination, state,
           result_sealed, sent_at + i, expires_at + i FROM call_keys, n`,
      )
      .bind(MAX_KEPT_ANSWERS)
      .run();
    h.clock.at += 60_000;
    // Only some claims look for answers past the cap.
    let n = 2;
    while (!trimsAnswers(await keyDigest(`order-${n}`))) n += 1;
    await h.call(`order-${n}`);
    const { kept } = (await h.db
      .prepare('SELECT COUNT(result_sealed) AS kept FROM call_keys')
      .first<{ kept: number }>()) as { kept: number };
    expect(kept).toBe(MAX_KEPT_ANSWERS);
    expect(payload(await h.call('order-1')).status).toBe('already_sent');
  });

  it('forgets the calls of a deleted connection', async () => {
    const h = await setup();
    await h.call('order-1');
    const { id } = (await h.db.prepare('SELECT connection_id AS id FROM call_keys').first<{ id: string }>()) as {
      id: string;
    };
    expect((await h.api('DELETE', `/connections/${id}`, h.manager)).status).toBe(204);
    expect((await h.db.prepare('SELECT * FROM call_keys').all()).results).toEqual([]);
  });

  it('sends nothing when the key cannot be recorded', async () => {
    const h = await setup();
    await h.db
      .prepare("CREATE TRIGGER no_keys BEFORE INSERT ON call_keys BEGIN SELECT RAISE(ABORT, 'full'); END")
      .run();
    expect(payload(await h.call('order-1')).error).toMatchObject({ code: 'unavailable', retryable: true });
    expect(h.sent).toHaveLength(0);
    expect((await auditRows(h, 'gateway.tool.invoke')).at(-1)).toMatchObject({ outcome: 'error' });
    await h.db.prepare('DROP TRIGGER no_keys').run();
    expect(code(await h.call('order-1'))).toBe('ok');
  });

  it('gives no key to an upstream that takes another shape, and fills an empty one', async () => {
    const h = await setup();
    h.gate.fail = true;
    const invoice = payload(await h.call('i-1', {}, { tool: 'create_invoice' })).error;
    expect(invoice).toMatchObject({ outcome: 'unknown', retryable: false });
    expect(h.sent[0]).not.toHaveProperty('idempotency_key');
    h.gate.fail = false;
    await h.call('o-1', { text: 'go', idempotency_key: ' ' }, { tool: 'create_order' });
    expect(h.sent[1]?.idempotency_key).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('never sends a lost call to another destination', async () => {
    const h = await setup();
    const order = { tool: 'create_order' };
    h.gate.fail = true;
    await h.call('order-1', undefined, order);
    h.gate.fail = false;
    const { destination } = (await h.db.prepare('SELECT destination FROM call_keys').first()) as Payload;
    await h.db.prepare("UPDATE call_keys SET destination = 'https://elsewhere.test/mcp'").run();
    expect(code(await h.call('order-1', undefined, order))).toBe('outcome_unknown');
    expect(h.sent).toHaveLength(1);
    await h.db.prepare('UPDATE call_keys SET destination = ?').bind(destination).run();
    expect(code(await h.call('order-1', undefined, order))).toBe('ok');
  });

  it('asks for only one of two calls that race under one key', async () => {
    const h = await setup({ allowed: false });
    const answers = await Promise.all([h.call('order-1'), h.call('order-1', { text: 'other' })]);
    const asked = answers.filter((answer) => !answer.isError);
    expect(asked).toHaveLength(1);
    expect(answers.filter((answer) => answer.isError).map(code)).toEqual(['idempotency_conflict']);
    expect((await h.db.prepare('SELECT id FROM approvals').all()).results).toHaveLength(1);
  });

  it('says the approved call is starting while the first one is about to take the key', async () => {
    const h = await setup({ allowed: false });
    const args = { text: 'x'.repeat(20_000) };
    const held = payload(await h.call('order-1', args));
    await h.api('POST', `/approvals/${held.approvalId}/decision`, h.manager, { decision: 'approved' });
    await h.db.prepare("UPDATE approvals SET status = 'consumed', consumed_at = ?").bind(h.clock.at).run();
    const repeat = () => h.call('order-1', args, { approvalId: held.approvalId });
    expect(code(await repeat())).toBe('call_in_progress');
    h.clock.at += 60_000;
    expect(code(await repeat())).toBe('approval_invalid');
    expect(h.sent).toHaveLength(0);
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
    for (const schema of [OPTIONAL_KEY, { type: ['string', 'null'] }]) {
      expect(upstreamKeyProperty({ properties: { idempotency_key: schema } })).toBe('idempotency_key');
    }
    expect(named('key')).toBeUndefined();
    expect(upstreamKeyProperty(null)).toBeUndefined();
  });
});
