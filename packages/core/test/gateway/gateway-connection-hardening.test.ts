import { describe, expect, it } from 'vitest';
import { MAX_CONNECTIONS_PER_OWNER, MAX_POLICIES_PER_OWNER } from '../../src/modules/gateway/index.js';
import { API_KEY, API_KEY_HEADER } from '../upstream/fake-upstream.js';
import {
  auditRows as audit,
  CREDENTIAL,
  countRows as count,
  createGatewayHarness,
  payload,
} from './gateway-harness.js';

const MANAGE = 'mcp:manage';

describe('gateway: replacing a connection credential', () => {
  it('fixes a rejected credential in place, re-tests it and never echoes or audits the value', async () => {
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE);
    const wrong = { type: 'api_key', headers: { [API_KEY_HEADER]: 'wrong-synthetic-key' } };
    const added = await h.api('POST', '/connections', manager, {
      name: 'up',
      url: 'https://upstream.test/mcp',
      credential: wrong,
    });
    expect(added.json.connection.status).toBe('auth_required');
    const id = added.json.connection.id as string;

    const invalid = await h.api('PATCH', `/connections/${id}`, manager, {
      credential: { type: 'api_key', headers: { 'Bad Header': 'leaky-secret-value' } },
    });
    expect(invalid.status).toBe(400);
    expect(JSON.stringify(invalid.json)).not.toContain('leaky-secret-value');

    const fixed = await h.api('PATCH', `/connections/${id}`, manager, { credential: CREDENTIAL });
    expect(fixed.status).toBe(200);
    expect(fixed.json.connection).toMatchObject({ id, status: 'connected', lastError: null, authType: 'api_key' });
    expect(fixed.json.catalog).toMatchObject({ total: 3, added: 3 });
    const agent = await h.mcp(await h.token('mcp:discover mcp:invoke'));
    const echo = await agent.callTool({
      name: 'mcp_call_tool',
      arguments: { server: 'up', tool: 'echo', arguments: { text: 'ok' } },
    });
    expect(echo.content).toEqual([{ type: 'text', text: 'ok' }]);

    const rows = await audit(h, 'gateway.connection.update');
    expect(rows.map((r) => [r.outcome, r.detail])).toEqual([
      ['denied', { reason: 'invalid_credential' }],
      ['success', { authReplaced: true, authType: 'api_key' }],
    ]);
    const auditText = JSON.stringify((await h.db.prepare('SELECT * FROM audit_events').all()).results);
    for (const text of [...h.bodies, auditText]) {
      expect(text).not.toContain(API_KEY);
      expect(text).not.toContain('wrong-synthetic-key');
      expect(text).not.toContain('leaky-secret-value');
    }
    expect((await h.api('PATCH', `/connections/${id}`, manager, {})).status).toBe(400);
  });
});

describe('gateway: refused connection changes are audited', () => {
  it('records the error code of each refused POST without the submitted values', async () => {
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE);
    await h.addConnection(manager, 'up');
    await h.api('POST', '/connections', manager, {
      name: 'up',
      url: 'https://upstream.test/mcp',
      credential: CREDENTIAL,
    });
    await h.api('POST', '/connections', manager, { name: 'meta', url: 'http://169.254.169.254/latest' });
    await h.api('POST', '/connections', manager, { name: 'Bad Name', url: 'https://upstream.test/mcp' });
    await h.api('POST', '/connections', manager, { name: 'x', url: 'https://u.test', token: 'stray-value' });
    const rows = await audit(h, 'gateway.connection.add');
    expect(rows.map((r) => [r.outcome, r.detail.reason ?? null])).toEqual([
      ['success', null],
      ['denied', 'name_taken'],
      ['denied', 'blocked_destination'],
      ['denied', 'invalid_name'],
      ['denied', 'invalid_request'],
    ]);
    const text = JSON.stringify(rows);
    for (const value of ['169.254.169.254', 'Bad Name', 'stray-value', API_KEY]) expect(text).not.toContain(value);
  });
});

describe('gateway: deleting a connection', () => {
  it('removes its catalog, policies and approvals with it', async () => {
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE, 'user-1', 'console');
    const id = (await h.addConnection(manager, 'up')).json.connection.id as string;
    const keep = (await h.addConnection(manager, 'keep')).json.connection.id as string;
    await h.api('POST', '/policies', manager, { level: 'connection', target: id, action: 'invoke', effect: 'deny' });
    await h.api('POST', '/policies', manager, {
      level: 'tool',
      target: `${id}/fails`,
      action: 'invoke',
      effect: 'approve',
    });
    await h.api('POST', '/policies', manager, {
      level: 'connection',
      target: keep,
      action: 'invoke',
      effect: 'approve',
    });
    const agent = await h.mcp(await h.token('mcp:discover mcp:invoke', 'user-1', 'agent'));
    const pending = payload(
      await agent.callTool({ name: 'mcp_call_tool', arguments: { server: 'keep', tool: 'fails', arguments: {} } }),
    );
    await h.db.prepare('UPDATE approvals SET connection_id = ? WHERE id = ?').bind(id, pending.approvalId).run();

    expect((await h.api('DELETE', `/connections/${id}`, manager)).status).toBe(204);
    for (const table of ['catalog_tools', 'approvals']) {
      expect(await count(h, `SELECT COUNT(*) AS n FROM ${table} WHERE connection_id = ?`, id)).toBe(0);
    }
    expect(await count(h, "SELECT COUNT(*) AS n FROM policies WHERE target = ? OR target LIKE ? || '/%'", id, id)).toBe(
      0,
    );
    expect(await count(h, 'SELECT COUNT(*) AS n FROM policies WHERE target = ?', keep)).toBe(1);
    expect(await count(h, 'SELECT COUNT(*) AS n FROM catalog_tools WHERE connection_id = ?', keep)).toBe(3);
  });
});

describe('gateway: per-owner caps', () => {
  it('caps connections per owner', async () => {
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE);
    await h.api('GET', '/connections', manager); // the schema migrates on first use
    const insert = h.db.prepare(
      `INSERT INTO upstream_connections (id, owner, name, url, auth_type, status, enabled, created_at, updated_at)
       VALUES (?, 'user-1', ?, 'https://upstream.test/mcp', 'none', 'pending', 1, 1, 1)`,
    );
    for (let i = 0; i < MAX_CONNECTIONS_PER_OWNER - 1; i += 1) await insert.bind(`seed-${i}`, `seed-${i}`).run();
    expect((await h.addConnection(manager, 'last')).status).toBe(201);
    const over = await h.addConnection(manager, 'over');
    expect(over.status).toBe(409);
    expect(over.json.error).toBe('limit_reached');
    expect((await h.addConnection(await h.token(MANAGE, 'user-2'), 'other')).status).toBe(201);
    expect((await audit(h, 'gateway.connection.add')).at(-2)?.detail.reason).toBe('limit_reached');
  });

  it('caps policies per owner', async () => {
    const h = await createGatewayHarness();
    const manager = await h.token(MANAGE);
    await h.api('GET', '/connections', manager); // the schema migrates on first use
    const insert = h.db.prepare(
      `INSERT INTO policies (id, owner, level, target, action, effect, created_at)
       VALUES (?, 'user-1', 'user', '*', 'discover', 'deny', 1)`,
    );
    for (let i = 0; i < MAX_POLICIES_PER_OWNER - 1; i += 1) await insert.bind(`seed-${i}`).run();
    const rule = { action: 'invoke', effect: 'deny' };
    expect((await h.api('POST', '/policies', manager, rule)).status).toBe(201);
    const over = await h.api('POST', '/policies', manager, rule);
    expect(over.status).toBe(409);
    expect(over.json.error).toBe('limit_reached');
    expect(await count(h, "SELECT COUNT(*) AS n FROM policies WHERE owner = 'user-1'")).toBe(MAX_POLICIES_PER_OWNER);
    expect((await h.api('POST', '/policies', await h.token(MANAGE, 'user-2'), rule)).status).toBe(201);
  });
});
