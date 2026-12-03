import { describe, expect, it } from 'vitest';
import { parseConfig } from '../../src/config.js';
import { destinationPolicyFor, MAX_BODY_BYTES } from '../../src/modules/gateway/index.js';
import { ISSUER, RESOURCE } from '../helpers.js';
import { auditRows as audit, countRows as count, createGatewayHarness, stubResolver } from './gateway-harness.js';

const MANAGE = 'mcp:manage';

type Harness = Awaited<ReturnType<typeof createGatewayHarness>>;

describe('gateway: request body cap', () => {
  const send = async (h: Harness, init: RequestInit) =>
    h.fetchApp('https://gw.test/api/v1/connections', {
      method: 'POST',
      ...init,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${await h.token(MANAGE)}`,
        ...init.headers,
      },
    });

  it('refuses a declared oversized body before reading it', async () => {
    const h = await createGatewayHarness();
    const res = await send(h, { body: '{}', headers: { 'content-length': String(MAX_BODY_BYTES + 1) } });
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe('payload_too_large');
  });

  it('stops reading a streamed body once it passes the cap', async () => {
    const h = await createGatewayHarness();
    const chunk = new Uint8Array(16 * 1024).fill(0x20);
    const total = 64;
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > total) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const res = await send(h, { body, duplex: 'half' } as RequestInit);
    expect(res.status).toBe(413);
    expect(pulled).toBeLessThan(total / 2);
    expect(
      await count(
        h,
        'SELECT COUNT(*) AS n FROM audit_events WHERE action = ? AND outcome = ?',
        'gateway.connection.add',
        'denied',
      ),
    ).toBe(1);
  });
});

describe('gateway: concurrent refreshes', () => {
  it('lets two refreshes of one connection that both add a tool succeed', async () => {
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE);
    const id = (await h.addConnection(manager, 'up')).json.connection.id as string;
    h.tools.current = [
      ...h.tools.current,
      { name: 'newtool', description: 'n', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
    ];
    const both = await Promise.all([
      h.api('POST', `/connections/${id}/refresh`, manager),
      h.api('POST', `/connections/${id}/refresh`, manager),
    ]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect((await h.api('GET', `/connections/${id}`, manager)).json.connection.status).toBe('connected');
    expect(await count(h, 'SELECT COUNT(*) AS n FROM catalog_tools WHERE connection_id = ?', id)).toBe(4);
  });
});

describe('gateway: SSRF deny list covers every instance host', () => {
  it('denies each ALLOWED_HOSTS alias but leaves loopback names to the private-network opt-in', async () => {
    const config = parseConfig(
      { MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, ALLOWED_HOSTS: 'alias.gw.test, other.example' },
      { version: 't' },
    );
    const policy = destinationPolicyFor(config, stubResolver);
    expect(policy.deniedHostSuffixes).toEqual(expect.arrayContaining(['gw.test', 'alias.gw.test', 'other.example']));
    const local = parseConfig(
      { MCP_RESOURCE_URL: 'http://127.0.0.1:8787/mcp', OAUTH_ISSUER: ISSUER },
      { version: 't' },
    );
    expect(destinationPolicyFor(local, stubResolver).deniedHostSuffixes).not.toContain('localhost');

    const h = await createGatewayHarness({ ALLOWED_HOSTS: 'alias.gw.test' });
    const manager = await h.token(MANAGE);
    const res = await h.api('POST', '/connections', manager, { name: 'self', url: 'https://alias.gw.test/mcp' });
    expect(res.status).toBe(400);
    expect(res.json.error).toBe('blocked_destination');
    expect((await audit(h, 'gateway.connection.add'))[0]).toMatchObject({
      outcome: 'denied',
      detail: { reason: 'blocked_destination' },
    });
    expect(JSON.stringify(await audit(h, 'gateway.connection.add'))).not.toContain('alias.gw.test');
  });
});
